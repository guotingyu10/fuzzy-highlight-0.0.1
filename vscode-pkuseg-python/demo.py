import pkuseg

print("Initializing pkuseg with 'news' model...")
# Note: 'default' model is missing in the source repo, so we use 'news' which auto-downloads.
seg = pkuseg.pkuseg(model_name='news')

text = seg.cut('1.关爱学生要求教师做到关心爱护全体学生，平等公正对待学生，对学生严慈相济，关心学生健康。')
print("Segmentation Result:", text)
