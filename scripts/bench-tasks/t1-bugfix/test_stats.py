from stats import mean, median

assert mean([1, 2, 3]) == 2.0, f"mean([1,2,3]) = {mean([1, 2, 3])}"
assert mean([5]) == 5.0, f"mean([5]) = {mean([5])}"
assert mean([-2, 2]) == 0.0, f"mean([-2,2]) = {mean([-2, 2])}"
assert median([1, 3, 2]) == 2, f"median([1,3,2]) = {median([1, 3, 2])}"
assert median([1, 2, 3, 4]) == 2.5, f"median([1,2,3,4]) = {median([1, 2, 3, 4])}"
print("all tests passed")
